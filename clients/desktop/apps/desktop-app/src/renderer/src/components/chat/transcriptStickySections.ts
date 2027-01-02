import { isHumanAuthoredUserMessage } from '@canopy/agent-transcript/transcript-storage';
import type { TurnGroup, TurnGroupOrMessage } from './types';

export interface TranscriptStickySection {
  key: string;
  startIndex: number;
  items: TurnGroupOrMessage[];
  stickyGroup?: TurnGroup;
}

function startsStickySection(item: TurnGroupOrMessage): boolean {
  const message = item.kind === 'turn-group' ? item.userMessage : item.message;
  return isHumanAuthoredUserMessage(message);
}

function startsLeadingAgentSection(
  item: TurnGroupOrMessage,
  current: TranscriptStickySection | undefined,
): boolean {
  return (
    item.kind === 'turn-group' &&
    item.userMessage.userMessageSource === 'agent' &&
    current !== undefined &&
    current.startIndex === 0 &&
    current.items.every((entry) => entry.kind === 'standalone')
  );
}

export function computeTranscriptStickySections(
  items: readonly TurnGroupOrMessage[],
  revertedUserMessageIds: ReadonlySet<string>,
  maxItemsPerSection = Number.POSITIVE_INFINITY,
): TranscriptStickySection[] {
  const sections: TranscriptStickySection[] = [];
  const sectionItemLimit = Math.max(1, Math.floor(maxItemsPerSection));
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (
      sections.length === 0 ||
      startsStickySection(item) ||
      startsLeadingAgentSection(item, sections[sections.length - 1])
    ) {
      const stickyGroup =
        item.kind === 'turn-group' &&
        startsStickySection(item) &&
        !revertedUserMessageIds.has(item.userMessage.id)
          ? item
          : undefined;
      sections.push({
        key: item.kind === 'turn-group' ? item.userMessage.id : item.message.id,
        startIndex: index,
        items: [item],
        ...(stickyGroup ? { stickyGroup } : {}),
      });
      continue;
    }
    const currentSection = sections[sections.length - 1];
    if (currentSection.items.length >= sectionItemLimit) {
      const itemId =
        item.kind === 'turn-group' ? item.userMessage.id : item.message.id;
      sections.push({
        key: `${currentSection.key}:continuation:${itemId}`,
        startIndex: index,
        items: [item],
        ...(currentSection.stickyGroup
          ? { stickyGroup: currentSection.stickyGroup }
          : {}),
      });
      continue;
    }
    currentSection.items.push(item);
  }
  return sections;
}
