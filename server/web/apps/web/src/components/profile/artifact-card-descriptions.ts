import type { PublicProfileArtifactCard } from '@canopy/protocol/profile';
import { markdownToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';

export function withPlainTextArtifactDescriptions(
  cards: readonly PublicProfileArtifactCard[],
): PublicProfileArtifactCard[] {
  return cards.map((card): PublicProfileArtifactCard => {
    if (card.kind === 'skill') {
      return {
        ...card,
        pinnedDescription: markdownToPlainText(card.pinnedDescription),
      };
    }
    if (card.kind === 'pipeline') {
      return { ...card, description: markdownToPlainText(card.description) };
    }
    return card;
  });
}
