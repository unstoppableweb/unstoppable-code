import { create } from 'zustand';
import {
  createDefaultSidebarNavLayout,
  reconcileSidebarNavLayout,
} from '@canopy/desktop-shared/lib/sidebar-nav-layout';
import {
  DEFAULT_SIDEBAR_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '@canopy/desktop-shared/constants/preferences';
import type {
  PreferencesData,
  SidebarNavLayout,
} from '@canopy/desktop-shared/types';
import { hydrateDesktopSidebarSections } from './sidebarSectionsStore';
import {
  shouldReserveSidebarTrafficLightRegion,
  sidebarMinWidthPx,
} from '@/components/sidebar-layout';
import { readUiZoomFactor } from '@/lib/ui-zoom-factor';
import { localPlatform } from '@/lib/local-platform';

export {
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  DEFAULT_SIDEBAR_WIDTH as SIDEBAR_DEFAULT_WIDTH,
};

const WIDTH_SAVE_DEBOUNCE_MS = 300;

function currentMinWidth(): number {
  const platform: NodeJS.Platform = localPlatform();
  return sidebarMinWidthPx(
    shouldReserveSidebarTrafficLightRegion(platform),
    readUiZoomFactor(),
  );
}

function clampWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(currentMinWidth(), width));
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

function persistPreferences(partial: Partial<PreferencesData>): void {
  void window.api.savePreferences(partial).catch(() => {});
}

function scheduleWidthSave(width: number): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistPreferences({ sidebarWidth: width });
  }, WIDTH_SAVE_DEBOUNCE_MS);
}

const HIDDEN_SAVE_DELAY_MS = 300;
let hiddenSaveTimer: ReturnType<typeof setTimeout> | null = null;
let unsavedHidden: boolean | null = null;

function scheduleHiddenSave(hidden: boolean): void {
  unsavedHidden = hidden;
  if (hiddenSaveTimer !== null) {
    clearTimeout(hiddenSaveTimer);
  }
  hiddenSaveTimer = setTimeout(() => {
    hiddenSaveTimer = null;
    unsavedHidden = null;
    persistPreferences({ sidebarCollapsed: hidden });
  }, HIDDEN_SAVE_DELAY_MS);
}

function keepSameNavLayout(
  current: SidebarNavLayout,
  next: SidebarNavLayout,
): SidebarNavLayout {
  return current.moreStartIndex === next.moreStartIndex &&
    current.order.length === next.order.length &&
    current.order.every((key, index) => key === next.order[index])
    ? current
    : next;
}

interface SidebarStore {
  hidden: boolean;
  persistedHidden: boolean;
  previewing: boolean;
  previewPresented: boolean;
  previewSlidIn: boolean;
  width: number;
  hydrated: boolean;
  sidebarNavLayout: SidebarNavLayout;
  hydrateFromPreferences: (prefs: PreferencesData) => void;
  syncFromPreferences: (prefs: PreferencesData) => void;
  setHidden: (hidden: boolean) => void;
  setPreviewing: (previewing: boolean) => void;
  setPreviewPresented: (presented: boolean) => void;
  setPreviewSlidIn: (slidIn: boolean) => void;
  toggleHidden: () => void;
  setHiddenTransient: (hidden: boolean) => void;
  restorePersistedHidden: () => void;
  setWidth: (width: number) => void;
  setSidebarNavLayout: (layout: SidebarNavLayout) => void;
  titlebarHostCount: number;
  registerTitlebarHost: () => void;
  unregisterTitlebarHost: () => void;
}

export const useSidebarStore = create<SidebarStore>((set, get) => ({
  hidden: false,
  persistedHidden: false,
  previewing: false,
  previewPresented: false,
  previewSlidIn: false,
  width: DEFAULT_SIDEBAR_WIDTH,
  hydrated: false,
  sidebarNavLayout: createDefaultSidebarNavLayout(),
  titlebarHostCount: 0,

  hydrateFromPreferences: (prefs): void => {
    hydrateDesktopSidebarSections(prefs);
    set({
      hidden: prefs.sidebarCollapsed,
      persistedHidden: prefs.sidebarCollapsed,
      previewing: false,
      width: clampWidth(prefs.sidebarWidth),
      sidebarNavLayout: reconcileSidebarNavLayout(prefs.sidebarNavLayout),
      hydrated: true,
    });
  },

  syncFromPreferences: (prefs): void => {
    hydrateDesktopSidebarSections(prefs);
    const { hidden, persistedHidden, previewing } = get();
    const transientOverrideActive = hidden !== persistedHidden;
    const savedHidden = unsavedHidden ?? prefs.sidebarCollapsed;
    const nextHidden = transientOverrideActive ? hidden : savedHidden;
    set({
      hidden: nextHidden,
      persistedHidden: savedHidden,
      previewing: nextHidden ? previewing : false,
      width: clampWidth(prefs.sidebarWidth),
      sidebarNavLayout: keepSameNavLayout(
        get().sidebarNavLayout,
        reconcileSidebarNavLayout(prefs.sidebarNavLayout),
      ),
    });
  },

  setHidden: (hidden): void => {
    set({ hidden, persistedHidden: hidden, previewing: false });
    scheduleHiddenSave(hidden);
  },

  toggleHidden: (): void => {
    get().setHidden(!get().hidden);
  },

  setPreviewing: (previewing): void => {
    if (previewing && !get().hidden) return;
    set({ previewing });
  },

  setPreviewPresented: (presented): void => {
    set({
      previewPresented: presented,
      ...(presented ? {} : { previewSlidIn: false }),
    });
  },

  setPreviewSlidIn: (slidIn): void => {
    set({ previewSlidIn: slidIn });
  },

  setHiddenTransient: (hidden): void => {
    set({ hidden, previewing: hidden ? get().previewing : false });
  },

  restorePersistedHidden: (): void => {
    const hidden = get().persistedHidden;
    set({ hidden, previewing: hidden ? get().previewing : false });
  },

  setWidth: (width): void => {
    const clamped = clampWidth(width);
    set({ width: clamped });
    scheduleWidthSave(clamped);
  },

  setSidebarNavLayout: (layout): void => {
    set({ sidebarNavLayout: layout });
    persistPreferences({ sidebarNavLayout: layout });
  },

  registerTitlebarHost: (): void => {
    set({ titlebarHostCount: get().titlebarHostCount + 1 });
  },

  unregisterTitlebarHost: (): void => {
    set({ titlebarHostCount: Math.max(0, get().titlebarHostCount - 1) });
  },
}));
