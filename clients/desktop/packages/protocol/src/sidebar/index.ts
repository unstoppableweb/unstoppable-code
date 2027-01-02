export interface SidebarNavLayout {
  order: string[];
  moreStartIndex: number;
}

const SIDEBAR_NAV_ITEM_KEY_TUPLE = [
  'app-advisor',
  'decisions',
  'workflows',
  'plugins',
  'feed',
  'remote-control',
  'statistics',
  'audit',
  'workers',
  'shared-artifacts',
] as const;

export type SidebarNavItemKey = (typeof SIDEBAR_NAV_ITEM_KEY_TUPLE)[number];

export const SIDEBAR_NAV_ITEM_KEYS: readonly string[] =
  SIDEBAR_NAV_ITEM_KEY_TUPLE;

export const RETIRED_SIDEBAR_NAV_KEY_ALIASES: Readonly<
  Record<string, SidebarNavItemKey>
> = Object.freeze({
  automations: 'workflows',
  pipelines: 'workflows',
});

function resolveRetiredSidebarNavKey(key: string): string {
  return Object.prototype.hasOwnProperty.call(
    RETIRED_SIDEBAR_NAV_KEY_ALIASES,
    key,
  )
    ? RETIRED_SIDEBAR_NAV_KEY_ALIASES[key]
    : key;
}

const DEFAULT_MORE_START_INDEX = SIDEBAR_NAV_ITEM_KEYS.length;

export const DEFAULT_SIDEBAR_NAV_LAYOUT: SidebarNavLayout = {
  order: [...SIDEBAR_NAV_ITEM_KEYS],
  moreStartIndex: DEFAULT_MORE_START_INDEX,
};

export const LEGACY_DEFAULT_SIDEBAR_NAV_LAYOUT: {
  readonly order: readonly string[];
  readonly moreStartIndex: number;
} = Object.freeze({
  order: Object.freeze([
    'app-advisor',
    'automations',
    'plugins',
    'pipelines',
    'overview',
    'kanban',
    'environments',
    'agents',
    'statistics',
    'remote-control',
    'audit',
    'workers',
  ]),
  moreStartIndex: 4,
});

export function isLegacyDefaultSidebarNavLayout(
  layout: SidebarNavLayout | undefined,
): boolean {
  if (!layout || !Array.isArray(layout.order)) return false;
  return (
    matchesLegacyLayout(layout, LEGACY_DEFAULT_SIDEBAR_NAV_LAYOUT) ||
    matchesLegacyLayout(layout, getProjectedLegacySidebarNavLayout())
  );
}

let projectedLegacySidebarNavLayout:
  | { readonly order: readonly string[]; readonly moreStartIndex: number }
  | undefined;

function getProjectedLegacySidebarNavLayout(): {
  readonly order: readonly string[];
  readonly moreStartIndex: number;
} {
  if (!projectedLegacySidebarNavLayout) {
    const { keys, moreStartIndex } = collapseRetiredSidebarNavKeys(
      LEGACY_DEFAULT_SIDEBAR_NAV_LAYOUT.order,
      LEGACY_DEFAULT_SIDEBAR_NAV_LAYOUT.moreStartIndex,
      (key) => SIDEBAR_NAV_ITEM_KEYS.includes(key),
    );
    projectedLegacySidebarNavLayout = Object.freeze({
      order: Object.freeze(keys),
      moreStartIndex,
    });
  }
  return projectedLegacySidebarNavLayout;
}

function matchesLegacyLayout(
  layout: SidebarNavLayout,
  legacy: {
    readonly order: readonly string[];
    readonly moreStartIndex: number;
  },
): boolean {
  const legacyKeys = new Set(legacy.order);
  const storedLegacyKeys = layout.order.filter((key) => legacyKeys.has(key));
  if (storedLegacyKeys.length !== legacy.order.length) {
    return false;
  }
  if (!storedLegacyKeys.every((key, index) => key === legacy.order[index])) {
    return false;
  }
  const legacyKeysBeforeDivider = layout.order
    .slice(0, layout.moreStartIndex)
    .filter((key) => legacyKeys.has(key)).length;
  return legacyKeysBeforeDivider === legacy.moreStartIndex;
}

export function createDefaultSidebarNavLayout(): SidebarNavLayout {
  return {
    order: [...SIDEBAR_NAV_ITEM_KEYS],
    moreStartIndex: DEFAULT_MORE_START_INDEX,
  };
}

function normalizeDividerIndex(value: number): number {
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}

function collapseRetiredSidebarNavKeys(
  storedOrder: readonly unknown[],
  storedMoreStartIndex: number,
  isKnown: (key: string) => boolean,
): { keys: string[]; moreStartIndex: number } {
  const divider = normalizeDividerIndex(storedMoreStartIndex);
  const seen = new Set<string>();
  const keys: string[] = [];
  let moreStartIndex = 0;
  storedOrder.forEach((storedKey, storedIndex) => {
    if (typeof storedKey !== 'string') return;
    const key = resolveRetiredSidebarNavKey(storedKey);
    if (!isKnown(key) || seen.has(key)) return;
    seen.add(key);
    keys.push(key);
    if (storedIndex < divider) moreStartIndex += 1;
  });
  return { keys, moreStartIndex };
}

export function reconcileSidebarNavLayout(
  stored: Partial<SidebarNavLayout> | undefined,
): SidebarNavLayout {
  const storedOrder = Array.isArray(stored?.order) ? stored.order : [];
  const rawIndex =
    typeof stored?.moreStartIndex === 'number'
      ? stored.moreStartIndex
      : DEFAULT_SIDEBAR_NAV_LAYOUT.moreStartIndex;
  const { keys: known, moreStartIndex: storedMoreStartIndex } =
    collapseRetiredSidebarNavKeys(storedOrder, rawIndex, (key) =>
      SIDEBAR_NAV_ITEM_KEYS.includes(key),
    );
  const knownMain = known.slice(0, storedMoreStartIndex);
  const knownMore = known.slice(storedMoreStartIndex);
  const seen = new Set(known);
  const missingDefaultMain = DEFAULT_SIDEBAR_NAV_LAYOUT.order
    .slice(0, DEFAULT_SIDEBAR_NAV_LAYOUT.moreStartIndex)
    .filter((key) => !seen.has(key));
  const missingDefaultMore = DEFAULT_SIDEBAR_NAV_LAYOUT.order
    .slice(DEFAULT_SIDEBAR_NAV_LAYOUT.moreStartIndex)
    .filter((key) => !seen.has(key));
  const mainNav = [...knownMain, ...missingDefaultMain];
  const more = [...knownMore, ...missingDefaultMore];
  return { order: [...mainNav, ...more], moreStartIndex: mainNav.length };
}

export function splitSidebarNavLayout(layout: SidebarNavLayout): {
  mainNav: string[];
  more: string[];
} {
  return {
    mainNav: layout.order.slice(0, layout.moreStartIndex),
    more: layout.order.slice(layout.moreStartIndex),
  };
}

export * from './sidebar-item-groups';

export type SidebarSectionId = 'bots' | 'chats' | 'shared' | 'projects';

const SIDEBAR_SECTION_ID_TUPLE = [
  'bots',
  'chats',
  'shared',
  'projects',
] as const satisfies readonly SidebarSectionId[];

export const SIDEBAR_SECTION_IDS: readonly SidebarSectionId[] =
  SIDEBAR_SECTION_ID_TUPLE;

export function isSidebarSectionId(value: unknown): value is SidebarSectionId {
  return (
    typeof value === 'string' &&
    SIDEBAR_SECTION_ID_TUPLE.some((section) => section === value)
  );
}

export function canHideSidebarSection(section: SidebarSectionId): boolean {
  return section !== 'projects';
}

export interface SidebarSectionLayout {
  readonly order: readonly SidebarSectionId[];
  readonly hidden: readonly SidebarSectionId[];
}

export const DEFAULT_SIDEBAR_SECTION_LAYOUT: SidebarSectionLayout = {
  order: SIDEBAR_SECTION_IDS,
  hidden: [],
};

function sectionIdList(value: unknown): SidebarSectionId[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<SidebarSectionId>();
  for (const entry of value) {
    if (isSidebarSectionId(entry)) seen.add(entry);
  }
  return [...seen];
}

export function normalizeSidebarSectionLayout(
  value: unknown,
): SidebarSectionLayout | null {
  if (typeof value !== 'object' || value === null) return null;
  const order = sectionIdList(Reflect.get(value, 'order'));
  for (const [index, section] of SIDEBAR_SECTION_IDS.entries()) {
    if (order.includes(section)) continue;
    const before = SIDEBAR_SECTION_IDS.slice(0, index);
    let insertAt = 0;
    for (const [position, listed] of order.entries()) {
      if (before.includes(listed)) insertAt = position + 1;
    }
    order.splice(insertAt, 0, section);
  }
  const hidden = sectionIdList(Reflect.get(value, 'hidden')).filter(
    canHideSidebarSection,
  );
  return { order, hidden };
}

export function sameSidebarSectionLayout(
  a: SidebarSectionLayout,
  b: SidebarSectionLayout,
): boolean {
  return (
    a.order.length === b.order.length &&
    a.order.every((section, index) => b.order[index] === section) &&
    a.hidden.length === b.hidden.length &&
    a.hidden.every((section) => b.hidden.includes(section))
  );
}

const ACTIVITY_SECTIONS = ['attention', 'unread', 'working', 'idle'] as const;
export type SidebarActivitySection = (typeof ACTIVITY_SECTIONS)[number];
export type SidebarActivityCollapseKey =
  `activity:${SidebarActivitySection}:${string}`;
export type SidebarActivityCollapsed = Readonly<
  Record<SidebarActivityCollapseKey, boolean>
>;

export function isSidebarActivityCollapseKey(
  key: string,
): key is SidebarActivityCollapseKey {
  return ACTIVITY_SECTIONS.some((section) => {
    const prefix = `activity:${section}:`;
    return key.startsWith(prefix) && key.length > prefix.length;
  });
}

export function normalizeSidebarActivityCollapsed(
  value: unknown,
): SidebarActivityCollapsed | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const result: Record<SidebarActivityCollapseKey, boolean> = {};
  for (const [key, collapsed] of Object.entries(value)) {
    if (isSidebarActivityCollapseKey(key) && typeof collapsed === 'boolean')
      result[key] = collapsed;
  }
  return Object.keys(result).length ? result : null;
}

export type SidebarPinnedChatOrder = Readonly<
  Record<string, readonly string[]>
>;

export function normalizeSidebarPinnedChatOrderList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0) seen.add(entry);
  }
  return [...seen];
}

export function normalizeSidebarPinnedChatOrder(
  value: unknown,
): SidebarPinnedChatOrder | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, readonly string[]> = {};
  for (const [contextKey, entries] of Object.entries(value)) {
    if (contextKey.length === 0) continue;
    const normalized = normalizeSidebarPinnedChatOrderList(entries);
    if (normalized.length > 0) out[contextKey] = normalized;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function sameSidebarPinnedChatOrderList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return (
    left.length === right.length &&
    left.every((entry, index) => right[index] === entry)
  );
}

export const SIDEBAR_BOT_ORDER_MAX = 500;
const SIDEBAR_BOT_ID_MAX_LENGTH = 256;

export function normalizeSidebarBotOrder(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (ids.length === SIDEBAR_BOT_ORDER_MAX) break;
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > SIDEBAR_BOT_ID_MAX_LENGTH ||
      seen.has(entry)
    )
      continue;
    seen.add(entry);
    ids.push(entry);
  }
  return ids;
}

export function sameSidebarBotOrder(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((id, index) => b[index] === id);
}
