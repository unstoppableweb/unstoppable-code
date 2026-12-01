import {
  makeWorktreePanelKey,
  selectFocusedShareTab,
  type FocusedShareTabClassifier,
} from '@canopy/ui-app/panel-layout-store';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';

/**
 * The top row's Share (CAN-8222): the one labeled Share for the most
 * recently focused file or browser tab that is still visible, so clicking
 * into the chat or a terminal doesn't hide it.
 */
export type FocusedShareTarget =
  | { readonly kind: 'file'; readonly fileTabId: string }
  | { readonly kind: 'browser'; readonly browserId: string };

/** Desktop's file and browser tabs, by the ids their panels bind. */
export const classifyDesktopShareTab: FocusedShareTabClassifier<
  FocusedShareTarget
> = (tab) => {
  if (tab.kind === 'file-diff') {
    const fileTabId = tab.instance?.fileTabId;
    return fileTabId === undefined ? null : { kind: 'file', fileTabId };
  }
  if (tab.kind === 'browser') {
    const browserId = tab.instance?.browserId;
    return browserId === undefined ? null : { kind: 'browser', browserId };
  }
  return null;
};

/** The target as a short string, so the bar re-renders only when it moves. */
function targetKey(target: FocusedShareTarget | null): string {
  if (target === null) return '';
  return target.kind === 'file'
    ? `file:${target.fileTabId}`
    : `browser:${target.browserId}`;
}

function targetFromKey(key: string): FocusedShareTarget | null {
  if (key.startsWith('file:'))
    return { kind: 'file', fileTabId: key.slice('file:'.length) };
  if (key.startsWith('browser:'))
    return { kind: 'browser', browserId: key.slice('browser:'.length) };
  return null;
}

/**
 * The focused file or browser tab of a worktree's (or Cowork entry's)
 * layout, the same key its panels read from `usePanelPlacement()`. The
 * subscription returns a primitive, so unrelated layout commits don't
 * re-render the bar.
 */
export function useFocusedShareTarget(
  projectId: string,
  worktreeId: string,
): FocusedShareTarget | null {
  const layoutKey = makeWorktreePanelKey(projectId, worktreeId);
  const key = usePanelLayoutStore((state) =>
    targetKey(
      selectFocusedShareTab(state.layouts[layoutKey], classifyDesktopShareTab)
        ?.target ?? null,
    ),
  );
  return targetFromKey(key);
}
