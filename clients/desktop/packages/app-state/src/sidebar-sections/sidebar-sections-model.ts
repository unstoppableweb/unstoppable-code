import {
  DEFAULT_SIDEBAR_SECTION_LAYOUT,
  isSidebarActivityCollapseKey,
  isSidebarSectionId,
  normalizeSidebarBotOrder,
  normalizeSidebarPinnedChatOrder,
  normalizeSidebarPinnedChatOrderList,
  normalizeSidebarSectionLayout,
  sameSidebarBotOrder,
  sameSidebarPinnedChatOrderList,
  sameSidebarSectionLayout,
  type SidebarActivityCollapseKey,
  type SidebarActivitySection,
  type SidebarPinnedChatOrder,
  type SidebarSectionId,
  type SidebarSectionLayout,
} from '@canopy/protocol/sidebar';

export type { SidebarPinnedChatOrder, SidebarSectionId, SidebarSectionLayout };

export type SidebarSectionSortMode = 'manual' | 'last-updated';

export type SidebarSortableSectionId = 'projects' | 'chats';

export type SidebarCollapseKey =
  | SidebarActivityCollapseKey
  | `section:${SidebarSectionId}`
  | `project:${string}`;

export function sidebarActivityCollapseKey(
  section: SidebarActivitySection,
  contextKey: string,
): SidebarActivityCollapseKey {
  return `activity:${section}:${contextKey}`;
}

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

export function sidebarCollapseKeyProject(key: string): string | null {
  return key.startsWith('project:') ? key.slice('project:'.length) : null;
}

function isSidebarCollapseKey(key: string): key is SidebarCollapseKey {
  if (key.startsWith('project:')) return key.length > 'project:'.length;
  if (isSidebarActivityCollapseKey(key)) return true;
  return (
    key.startsWith('section:') &&
    isSidebarSectionId(key.slice('section:'.length))
  );
}

export interface SidebarSectionsPrefs {
  readonly collapsed: Readonly<Record<string, boolean>>;
  readonly sort: Readonly<
    Partial<Record<SidebarSortableSectionId, SidebarSectionSortMode>>
  >;
  readonly projectVisibility: Readonly<Record<string, boolean>>;
  readonly layout: SidebarSectionLayout;
  readonly pinnedChatOrder: SidebarPinnedChatOrder;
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

export function visibleSidebarSections(
  layout: SidebarSectionLayout,
): readonly SidebarSectionId[] {
  return layout.order.filter((section) => !layout.hidden.includes(section));
}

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
