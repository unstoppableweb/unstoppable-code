import { useEffect, useRef } from 'react';
import type { TabContextMenuItem } from '@canopy/ui-shared';
import { ChatIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  closeActivityTab,
  isActivityTabShown,
  openActivityInSidePanel,
} from '@/lib/panels/activity-section-panel-open';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import {
  useActivityCardStore,
  type ActivityPlacement,
} from '@/stores/activityCardStore';

/**
 * Showing the Activity tab in Minimal's main window (the Side Panel's tab, the
 * New tab list) makes the Side Panel where Activity lives, so the card stops
 * showing the same thing beside it. A layout that opens already showing the tab sets
 * the placement only while none is saved: it must not undo the person's
 * "In chat" from another task. With "In chat" saved, a layout that opens
 * with the tab in its main window (an older one, or one left from Advanced)
 * closes it on purpose, so Activity shows in one place. A tab in a pop-out
 * window stays.
 */
export function useActivityPlacementFollowsSidePanel(
  worktreeKey: string,
  enabled: boolean,
): void {
  const shown = usePanelLayoutStore(
    (state) => enabled && isActivityTabShown(state.layouts[worktreeKey]),
  );
  const setPlacement = useActivityCardStore((state) => state.setPlacement);
  const previous = useRef<{ worktreeKey: string; shown: boolean } | null>(null);
  useEffect(() => {
    if (!enabled) {
      // Turned back on (Advanced to Minimal, say), the layout counts as opened.
      previous.current = null;
      return;
    }
    const before = previous.current;
    previous.current = { worktreeKey, shown };
    const opened = before?.worktreeKey !== worktreeKey;
    const { placement, placementChosen } = useActivityCardStore.getState();
    if (opened && placementChosen && placement === 'chat') {
      closeActivityTab(worktreeKey, { mainWindowOnly: true });
      return;
    }
    const turnedOn = !opened && before?.shown === false;
    if (shown && (turnedOn || !placementChosen)) setPlacement('side-panel');
  }, [enabled, setPlacement, shown, worktreeKey]);
}

/**
 * Puts Activity in one place for every chat: in the chat as the card, or as
 * the Side Panel's Activity tab. Choosing one closes it in the other.
 */
export function placeActivity(
  worktreeKey: string,
  placement: ActivityPlacement,
): void {
  const store = useActivityCardStore.getState();
  if (placement === 'chat') {
    // The person chose this, so it closes the tab wherever it is, pop-outs
    // included; the close when a layout opens is automatic and spares them.
    closeActivityTab(worktreeKey);
    store.setPlacement('chat');
    // Moving it is a choice to see it, so the card shows even over a narrow chat.
    store.setCardShown(true);
  } else if (openActivityInSidePanel(worktreeKey)) {
    // Saved only once the tab is there, so Activity never shows nowhere.
    store.setPlacement('side-panel');
  }
}

/** The Activity tab's own menu row in Minimal: move Activity to the chat. */
export function activityTabMenuItems(
  worktreeKey: string,
  tab: { readonly kind: string },
): readonly TabContextMenuItem[] {
  if (tab.kind !== 'activity-section') return [];
  return [
    {
      key: 'activity-move-to-chat',
      label: 'Move to chat',
      icon: <ChatIcon aria-hidden="true" />,
      testId: 'panel-tab-context-activity-move-to-chat',
      onSelect: (): void => placeActivity(worktreeKey, 'chat'),
    },
  ];
}
