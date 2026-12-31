import { useState } from 'react';
import type { BotGlyph, BotImageGlyph } from '@canopy/protocol/bot-glyph';
import { NEW_BOT_COPY } from '@canopy/ui-app/bots';
import type { BotColorTheme } from '@canopy/ui-shared/components/bots';
import { useBotIdentityTiles } from './useBotIdentityTiles';

const DEFAULT_GLYPH: BotGlyph = { kind: 'default' };

export interface NewBotIdentity {
  readonly name: string;
  readonly glyph: BotGlyph;
  /** The person chose the avatar (not the first tile picked for them). */
  readonly glyphChosen: boolean;
  readonly suggestions: readonly string[];
  readonly tileSeeds: readonly string[];
  readonly selectedTile: number | null;
  readonly theme: BotColorTheme | null;
  /** A tile is being drawn, so Continue waits. */
  readonly busy: boolean;
  readonly rootRef: (element: HTMLDivElement | null) => void;
  readonly setName: (name: string) => void;
  readonly selectTile: (index: number) => void;
  readonly shuffle: () => void;
  readonly applyGenerated: (glyph: BotImageGlyph) => void;
  /** From the avatar's picker (icon, emoji, upload), or a saved avatar. */
  readonly setGlyph: (glyph: BotGlyph) => void;
}

/**
 * The New Bot setup's first card (CAN-10617): the shared identity tiles
 * (`useBotIdentityTiles`, as the onboarding's "Make it yours" step uses)
 * over local state. Nothing is saved here: the setup creates the Bot with
 * what the card holds once its job is answered. The first tile, drawn from
 * the name, is picked until the person chooses another avatar.
 */
export function useNewBotIdentity(): NewBotIdentity {
  const [name, setName] = useState('');
  const [glyph, setGlyphState] = useState<BotGlyph>(DEFAULT_GLYPH);
  const [glyphChosen, setGlyphChosen] = useState(false);
  const tiles = useBotIdentityTiles({
    botId: undefined,
    name,
    blankNameSeed: NEW_BOT_COPY.newBot,
    preselect: true,
    canDraw: true,
    onDrawn: (drawn): void => setGlyphState(drawn),
  });
  const chooseOther = (next: BotGlyph): void => {
    tiles.clearPick();
    setGlyphChosen(true);
    setGlyphState(next);
  };
  return {
    name,
    glyph,
    glyphChosen,
    suggestions: tiles.suggestions,
    tileSeeds: tiles.tileSeeds,
    selectedTile: tiles.selectedTile,
    theme: tiles.theme,
    busy: tiles.drawing,
    rootRef: tiles.rootRef,
    setName,
    selectTile: (index): void => {
      tiles.selectTile(index);
      setGlyphChosen(true);
    },
    shuffle: tiles.shuffle,
    applyGenerated: chooseOther,
    setGlyph: chooseOther,
  };
}
