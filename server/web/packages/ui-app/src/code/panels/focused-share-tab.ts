import type {
  PanelTabDescriptor,
  WorktreePanelLayout,
} from './panel-layout-store';

/**
 * The tab the top row's Share acts on (CAN-8222), as a host names it: a file
 * or a browser tab, by whatever id the host binds that tab to. `null` for
 * every other kind (chat, terminal, activity), which the walk skips.
 */
export type FocusedShareTabClassifier<Target> = (
  tab: PanelTabDescriptor,
) => Target | null;

export interface FocusedShareTab<Target> {
  readonly groupId: string;
  readonly panelId: string;
  readonly target: Target;
}

/** The layout fields the walk reads. */
export type FocusedShareTabLayout = Pick<
  WorktreePanelLayout,
  'groups' | 'mruGroupIds' | 'maximizedGroupId'
>;

/**
 * The most recently focused file or browser tab that is still visible
 * (CAN-8222): the one Share in the app's top row acts on it. Desktop and web
 * share this rule; each host classifies its own panel kinds.
 *
 * Walks the groups most recently focused first. A group missing from the
 * MRU list comes last, in the order the groups were added, so a newly
 * opened file has a Share
 * before it is clicked. It skips a group that no longer exists, a collapsed
 * group, a group hidden by another group's maximize, and a group whose
 * active tab is not a file or browser tab, so focusing the chat or a
 * terminal leaves Share where it was.
 *
 * It never falls back on shareability: the first visible file or browser
 * tab is the answer even when it can't be shared (a diff view, a file
 * outside the worktree), and then the top row shows no Share. It never walks
 * on to an older tab.
 */
export function selectFocusedShareTab<Target>(
  layout: FocusedShareTabLayout | undefined,
  classify: FocusedShareTabClassifier<Target>,
): FocusedShareTab<Target> | null {
  if (layout === undefined) return null;
  const { groups, mruGroupIds, maximizedGroupId } = layout;
  const recent = new Set(mruGroupIds);
  const order = [
    ...mruGroupIds,
    ...Object.keys(groups).filter((groupId) => !recent.has(groupId)),
  ];
  for (const groupId of order) {
    const group = groups[groupId];
    if (group === undefined) continue;
    if (group.collapsed !== undefined) continue;
    if (maximizedGroupId !== null && maximizedGroupId !== groupId) continue;
    const tab = group.tabs.find(
      (candidate) => candidate.panelId === group.activePanelId,
    );
    if (tab === undefined) continue;
    const target = classify(tab);
    if (target === null) continue;
    return { groupId, panelId: tab.panelId, target };
  }
  return null;
}
