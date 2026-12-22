/**
 * The left sidebar's section state, shared by desktop and web: what is
 * collapsed, how Projects and Chats sort, which projects the user hid, and
 * how far each project list is paged, the order of the sections, and the
 * order the person dragged the Bots into.
 *
 * Pure data. Each host persists it its own way through the store's host
 * adapter (desktop preferences, the web account's browser storage); the
 * surface reads and writes it through one store.
 */

import {
  DEFAULT_SIDEBAR_SECTION_LAYOUT,
  isSidebarSectionId,
  normalizeSidebarBotOrder,
  normalizeSidebarPinnedChatOrder,
  normalizeSidebarPinnedChatOrderList,
  normalizeSidebarSectionLayout,
  sameSidebarBotOrder,
  sameSidebarPinnedChatOrderList,
  sameSidebarSectionLayout,
  type SidebarPinnedChatOrder,
  type SidebarSectionId,
  type SidebarSectionLayout,
} from '@canopy/protocol/sidebar';

export type { SidebarPinnedChatOrder, SidebarSectionId, SidebarSectionLayout };

/** A section's ordering mode, structurally the protocol's `SidebarSortMode`. */
export type SidebarSectionSortMode = 'manual' | 'last-updated';

/** The sections that offer a sort choice. */
export type SidebarSortableSectionId = 'projects' | 'chats';

/**
 * Collapse is keyed by section or by project, so one map answers every
 * disclosure in the rail.
 */
export type SidebarCollapseKey =
  | `section:${SidebarSectionId}`
  | `project:${string}`;

export function sidebarSectionCollapseKey(
  section: SidebarSectionId,
): SidebarCollapseKey {
  return `section:${section}`;
}

export function sidebarProjectCollapseKey(
  projectLocalId: string,
): SidebarCollapseKey {
  return `project:${projectLocalId}`;
}

/** The project a collapse key names, or `null` for a section key. */
export function sidebarCollapseKeyProject(key: string): string | null {
  return key.startsWith('project:') ? key.slice('project:'.length) : null;
}

function isSidebarCollapseKey(key: string): key is SidebarCollapseKey {
  if (key.startsWith('project:')) return key.length > 'project:'.length;
  return (
    key.startsWith('section:') &&
    isSidebarSectionId(key.slice('section:'.length))
  );
}

export interface SidebarSectionsPrefs {
  /** Explicit collapse choices; a missing key falls back to the snapshot. */
  readonly collapsed: Readonly<Record<string, boolean>>;
  readonly sort: Readonly<
    Partial<Record<SidebarSortableSectionId, SidebarSectionSortMode>>
  >;
  /**
   * Explicit project visibility; a missing id follows the snapshot's
   * `hidden` flag.
   */
  readonly projectVisibility: Readonly<Record<string, boolean>>;
  /** The sections' order and the ones the user hid. */
  readonly layout: SidebarSectionLayout;
  /** Manual cross-folder order for hoisted pinned chats, keyed by context. */
  readonly pinnedChatOrder: SidebarPinnedChatOrder;
  /**
   * The Bot ids in the order the person dragged them into (CAN-10632);
   * empty keeps the Bots section's usual order.
   */
  readonly botOrder: readonly string[];
}

export const DEFAULT_SIDEBAR_SECTIONS_PREFS: SidebarSectionsPrefs = {
  collapsed: {},
  sort: {},
  projectVisibility: {},
  layout: DEFAULT_SIDEBAR_SECTION_LAYOUT,
  pinnedChatOrder: {},
  botOrder: [],
};

/** One user change, as the host persists it. */
export type SidebarSectionsPatch =
  | {
      readonly kind: 'collapsed';
      readonly key: SidebarCollapseKey;
      readonly value: boolean;
    }
  | {
      readonly kind: 'sort';
      readonly section: SidebarSortableSectionId;
      readonly value: SidebarSectionSortMode;
    }
  | {
      readonly kind: 'project-visibility';
      readonly projectLocalId: string;
      readonly value: boolean;
    }
  | {
      readonly kind: 'layout';
      readonly value: SidebarSectionLayout;
    }
  | {
      readonly kind: 'pinned-chat-order';
      readonly contextKey: string;
      readonly value: readonly string[];
    }
  | {
      readonly kind: 'bot-order';
      readonly value: readonly string[];
    };

export function applySidebarSectionsPatch(
  prefs: SidebarSectionsPrefs,
  patch: SidebarSectionsPatch,
): SidebarSectionsPrefs {
  switch (patch.kind) {
    case 'collapsed':
      return prefs.collapsed[patch.key] === patch.value
        ? prefs
        : {
            ...prefs,
            collapsed: { ...prefs.collapsed, [patch.key]: patch.value },
          };
    case 'sort':
      return prefs.sort[patch.section] === patch.value
        ? prefs
        : { ...prefs, sort: { ...prefs.sort, [patch.section]: patch.value } };
    case 'project-visibility':
      return prefs.projectVisibility[patch.projectLocalId] === patch.value
        ? prefs
        : {
            ...prefs,
            projectVisibility: {
              ...prefs.projectVisibility,
              [patch.projectLocalId]: patch.value,
            },
          };
    case 'layout':
      return sameSidebarSectionLayout(prefs.layout, patch.value)
        ? prefs
        : { ...prefs, layout: patch.value };
    case 'pinned-chat-order': {
      if (patch.contextKey.length === 0) return prefs;
      const nextList = normalizeSidebarPinnedChatOrderList(patch.value);
      const currentList = prefs.pinnedChatOrder[patch.contextKey];
      if (sameSidebarPinnedChatOrderList(currentList, nextList)) return prefs;
      const nextOrder: Record<string, readonly string[]> = {
        ...prefs.pinnedChatOrder,
      };
      if (nextList.length === 0) {
        delete nextOrder[patch.contextKey];
      } else {
        nextOrder[patch.contextKey] = nextList;
      }
      return { ...prefs, pinnedChatOrder: nextOrder };
    }
    case 'bot-order':
      return sameSidebarBotOrder(prefs.botOrder, patch.value)
        ? prefs
        : { ...prefs, botOrder: patch.value };
  }
}

/** The sections to render, in order, without the hidden ones. */
export function visibleSidebarSections(
  layout: SidebarSectionLayout,
): readonly SidebarSectionId[] {
  return layout.order.filter((section) => !layout.hidden.includes(section));
}

/**
 * Whether a project is hidden: the user's explicit choice when there is one,
 * otherwise the snapshot's own `hidden` flag (a paired computer's filter).
 */
export function isSidebarProjectHidden(
  prefs: Pick<SidebarSectionsPrefs, 'projectVisibility'>,
  project: { readonly localId: string; readonly hidden?: boolean },
): boolean {
  const choice = prefs.projectVisibility[project.localId];
  return choice === undefined ? project.hidden === true : !choice;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function booleanEntries(
  value: unknown,
  admit: (key: string) => boolean,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value))
    if (typeof entry === 'boolean' && admit(key)) out[key] = entry;
  return out;
}

function sortMode(value: unknown): SidebarSectionSortMode | undefined {
  return value === 'manual' || value === 'last-updated' ? value : undefined;
}

/**
 * Reads stored prefs (a host's own copy, which may be older or damaged):
 * anything unrecognized falls back to the default.
 */
export function parseSidebarSectionsPrefs(
  value: unknown,
): SidebarSectionsPrefs {
  if (!isRecord(value)) return DEFAULT_SIDEBAR_SECTIONS_PREFS;
  const sort: Partial<
    Record<SidebarSortableSectionId, SidebarSectionSortMode>
  > = {};
  if (isRecord(value.sort)) {
    const projects = sortMode(value.sort.projects);
    const chats = sortMode(value.sort.chats);
    if (projects !== undefined) sort.projects = projects;
    if (chats !== undefined) sort.chats = chats;
  }
  return {
    collapsed: booleanEntries(value.collapsed, isSidebarCollapseKey),
    sort,
    projectVisibility: booleanEntries(
      value.projectVisibility,
      (key) => key.length > 0,
    ),
    layout:
      normalizeSidebarSectionLayout(value.layout) ??
      DEFAULT_SIDEBAR_SECTION_LAYOUT,
    pinnedChatOrder:
      normalizeSidebarPinnedChatOrder(value.pinnedChatOrder) ?? {},
    botOrder: normalizeSidebarBotOrder(value.botOrder),
  };
}
