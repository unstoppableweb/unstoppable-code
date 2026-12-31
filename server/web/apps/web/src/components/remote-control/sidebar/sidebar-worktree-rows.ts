type RowWatcher = (
  element: HTMLDivElement,
  worktreeLocalId: string,
  mounted: boolean,
) => void;

const rows = new Map<string, { element: HTMLDivElement; worktree: string }>();
const watchers = new Set<RowWatcher>();

export function recordSidebarWorktreeRow(
  workspaceLocalId: string,
  worktreeLocalId: string,
  element: HTMLDivElement | null,
): void {
  const key = `${workspaceLocalId}\u0000${worktreeLocalId}`;
  const previous = rows.get(key);
  if (previous !== undefined) {
    rows.delete(key);
    for (const watch of watchers)
      watch(previous.element, worktreeLocalId, false);
  }
  if (element === null) return;
  rows.set(key, { element, worktree: worktreeLocalId });
  for (const watch of watchers) watch(element, worktreeLocalId, true);
}

export function watchSidebarWorktreeRows(watch: RowWatcher): () => void {
  watchers.add(watch);
  for (const { element, worktree } of rows.values())
    watch(element, worktree, true);
  return () => {
    watchers.delete(watch);
  };
}

const SHOWN_ROW_DELAY_MS = 400;

export function watchShownSidebarWorktreeRows(
  show: (worktreeLocalId: string) => void,
  hide?: (worktreeLocalId: string) => void,
): () => void {
  const worktreeOf = new Map<Element, string>();
  const settling = new Map<Element, ReturnType<typeof setTimeout>>();
  const onScreen = new Set<Element>();
  const leave = (element: Element): void => {
    clearTimeout(settling.get(element));
    settling.delete(element);
    const worktreeLocalId = worktreeOf.get(element);
    if (onScreen.delete(element) && worktreeLocalId !== undefined)
      hide?.(worktreeLocalId);
  };
  const visibility = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      leave(target);
      const worktreeLocalId = worktreeOf.get(target);
      if (!isIntersecting || worktreeLocalId === undefined) continue;
      settling.set(
        target,
        setTimeout(() => {
          settling.delete(target);
          onScreen.add(target);
          show(worktreeLocalId);
        }, SHOWN_ROW_DELAY_MS),
      );
    }
  });
  const stop = watchSidebarWorktreeRows((element, worktreeLocalId, mounted) => {
    if (mounted) {
      worktreeOf.set(element, worktreeLocalId);
      visibility.observe(element);
    } else {
      leave(element);
      worktreeOf.delete(element);
      visibility.unobserve(element);
    }
  });
  return () => {
    stop();
    visibility.disconnect();
    for (const timer of settling.values()) clearTimeout(timer);
  };
}
