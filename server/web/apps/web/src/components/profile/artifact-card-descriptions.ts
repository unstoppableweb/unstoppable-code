import type { PublicProfileArtifactCard } from '@canopy/protocol/profile';
import { markdownToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';

/**
 * Flatten the author Markdown in skill and pipeline card descriptions to one
 * plain-text line. The profile body runs this on the server, so the
 * interactive card grid receives display-ready text instead of parsing every
 * card in the browser.
 */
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
