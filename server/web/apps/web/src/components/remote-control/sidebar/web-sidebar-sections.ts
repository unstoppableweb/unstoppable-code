import {
  applySidebarSectionsPatch,
  createSidebarSectionsStore,
  DEFAULT_SIDEBAR_SECTIONS_PREFS,
  parseSidebarSectionsPrefs,
  sidebarProjectCollapseKey,
  sidebarSectionCollapseKey,
  type SidebarSectionId,
  type SidebarSectionsPrefs,
  type SidebarSectionsStore,
} from '@canopy/app-state';
import { useSyncExternalStore } from 'react';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';

/**
 * The web host for the shared sidebar sections store (`@canopy/app-state`):
 * the signed-in account's own copy in this browser, so a reload keeps what
 * the user collapsed, hid and sorted on every route, before any
 * snapshot arrives. A failed write (storage full or disabled) rolls the
 * change back in the store.
 */

/** Browser storage as this module uses it. */
export interface WebSidebarSectionsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY_PREFIX = 'canopy:sidebar-sections:v1:';
/**
 * The `/chat` shell's earlier copy of the Projects section's and each
 * project's collapse, read once when an account has no sections copy yet.
 */
const LEGACY_COLLAPSE_KEY = `canopy:portal:workspace-collapse:v1:${CHAT_SHELL_SESSION_ID}`;

function browserStorage(): WebSidebarSectionsStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function readLegacyCollapse(
  storage: WebSidebarSectionsStorage,
): SidebarSectionsPrefs {
  const legacy = parseJson(storage.getItem(LEGACY_COLLAPSE_KEY));
  if (!isRecord(legacy)) return DEFAULT_SIDEBAR_SECTIONS_PREFS;
  const collapsed: Record<string, boolean> = {};
  if (legacy.section === true)
    collapsed[sidebarSectionCollapseKey('projects')] = true;
  if (isRecord(legacy.workspaces)) {
    for (const [id, value] of Object.entries(legacy.workspaces))
      if (typeof value === 'boolean' && id.length > 0)
        collapsed[sidebarProjectCollapseKey(id)] = value;
  }
  return { ...DEFAULT_SIDEBAR_SECTIONS_PREFS, collapsed };
}

/** The account's stored prefs, or the earlier `/chat` collapse copy. */
export function readWebSidebarSections(
  accountKey: string,
  storage: WebSidebarSectionsStorage | null = browserStorage(),
): SidebarSectionsPrefs {
  if (storage === null) return DEFAULT_SIDEBAR_SECTIONS_PREFS;
  try {
    const raw = storage.getItem(`${KEY_PREFIX}${accountKey}`);
    return raw === null
      ? readLegacyCollapse(storage)
      : parseSidebarSectionsPrefs(parseJson(raw));
  } catch {
    return DEFAULT_SIDEBAR_SECTIONS_PREFS;
  }
}

/**
 * A sections store that keeps the account's sidebar state in this browser. It
 * starts at the defaults, as the server renders; `restoreWebSidebarSections`
 * applies the stored copy once the page is in the browser.
 */
export function createWebSidebarSectionsStore(
  accountKey: string,
  storage: WebSidebarSectionsStorage | null = browserStorage(),
): SidebarSectionsStore {
  // Saved changes when there is no storage: they last for this tab.
  let unstored = DEFAULT_SIDEBAR_SECTIONS_PREFS;
  return createSidebarSectionsStore({
    save: (patch): Promise<void> => {
      if (storage === null) {
        unstored = applySidebarSectionsPatch(unstored, patch);
        return Promise.resolve();
      }
      // Read back first, so another tab's changes are kept.
      const saved = readWebSidebarSections(accountKey, storage);
      const next = applySidebarSectionsPatch(saved, patch);
      if (next === saved) return Promise.resolve();
      try {
        storage.setItem(`${KEY_PREFIX}${accountKey}`, JSON.stringify(next));
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      return Promise.resolve();
    },
  });
}

/** Applies the account's stored sidebar state (call after hydration). */
export function restoreWebSidebarSections(
  store: SidebarSectionsStore,
  accountKey: string,
  storage: WebSidebarSectionsStorage | null = browserStorage(),
): void {
  store.hydrate(readWebSidebarSections(accountKey, storage));
}

function noSubscription(): () => void {
  return (): void => {};
}

/**
 * Whether a section is collapsed, for a host that may render without a
 * sections store (a surface with no rail): expanded then.
 */
export function useOptionalSidebarSectionCollapsed(
  store: SidebarSectionsStore | undefined,
  section: SidebarSectionId,
): boolean {
  const read = (): boolean =>
    store?.getState().rendered.collapsed[sidebarSectionCollapseKey(section)] ===
    true;
  return useSyncExternalStore(store?.subscribe ?? noSubscription, read, read);
}

const NO_BOT_ORDER: readonly string[] = [];

/**
 * The order the person dragged the Bots into (CAN-10632), for a host that may
 * render without a sections store: the usual order then.
 */
export function useOptionalSidebarBotOrder(
  store: SidebarSectionsStore | undefined,
): readonly string[] {
  const read = (): readonly string[] =>
    store?.getState().rendered.botOrder ?? NO_BOT_ORDER;
  return useSyncExternalStore(store?.subscribe ?? noSubscription, read, read);
}
