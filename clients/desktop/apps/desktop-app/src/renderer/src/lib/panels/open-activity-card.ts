import type { ActivitySectionId } from '@canopy/desktop-shared/types';
import {
  openContentPanel,
  type ContentPanelOpenResult,
} from './chat-panel-sync';

export function openActivityCardBesideChat(
  worktreeKey: string,
  section: { readonly id: ActivitySectionId; readonly title: string },
  originChatTabId: string,
): Promise<ContentPanelOpenResult> {
  return openContentPanel(
    worktreeKey,
    {
      kind: 'activity-card',
      panelId: `panel-activity-card-${section.id}`,
      title: section.title,
      instance: { sectionId: section.id },
    },
    { origin: { chatTabId: originChatTabId } },
  );
}
