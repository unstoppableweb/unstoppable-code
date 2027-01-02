import type { ArchivedChatSummary } from '@canopy/desktop-shared/types';
import { chatDisplayLabel } from '@canopy/desktop-shared/lib/chat-display-label';

interface StandaloneChatLabelOptions {
  customTitle?: string;
  title?: string;
  description?: string;
  liveTitle?: string;
  fallback: string;
}

export function getStandaloneChatDisplayLabel(
  options: StandaloneChatLabelOptions,
): string {
  return chatDisplayLabel(options);
}

export function getArchivedChatDisplayLabel(
  summary: Pick<ArchivedChatSummary, 'title' | 'description' | 'customTitle'>,
): string {
  return getStandaloneChatDisplayLabel({
    customTitle: summary.customTitle,
    title: summary.title,
    description: summary.description,
    fallback: 'Untitled chat',
  });
}
