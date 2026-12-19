import { useEffect, useRef, useState, type JSX } from 'react';
import {
  BotGlyph,
  drawBotTileAvatar,
  useBotColorTheme,
  type BotGlyphSize,
  type BotGlyphValue,
} from '@canopy/ui-shared/components/bots';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

// The storyboard's five presets for a bot named Juno, then other names.
const SEEDS = [
  'Juno',
  'Juno2',
  'Juno3',
  'Juno4',
  'Juno5',
  'Orchestrator',
  'Atlas',
  'Research Bot',
] as const;
const SIZES: readonly BotGlyphSize[] = ['xs', 'sm', 'md', 'lg', 'xl'];

/**
 * Draws every seed in the lab's current theme and shows each as the saved
 * image glyph, through the same `BotGlyph` the sidebar, Bot page and chat
 * author line use. A theme switch redraws them here; a saved avatar keeps
 * the colors it was drawn in.
 */
export function BotTileAvatarsSpecimen(): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const theme = useBotColorTheme(ref);
  const [glyphs, setGlyphs] = useState<ReadonlyMap<string, BotGlyphValue>>(
    new Map(),
  );
  useEffect(() => {
    if (!theme) return;
    let current = true;
    void Promise.all(
      SEEDS.map(
        async (seed): Promise<readonly [string, BotGlyphValue | null]> => [
          seed,
          await drawBotTileAvatar(seed, theme),
        ],
      ),
    ).then((drawn) => {
      if (!current) return;
      const next = new Map<string, BotGlyphValue>();
      for (const [seed, glyph] of drawn)
        if (glyph !== null) next.set(seed, glyph);
      setGlyphs(next);
    });
    return (): void => {
      current = false;
    };
  }, [theme]);
  const first = glyphs.get(SEEDS[0]);
  return (
    <div ref={ref} className="flex flex-col gap-6">
      <SpecimenPanel
        title="Samples"
        hint="Drawn from the seed shown under each, with no model or network. The same seed always draws the same tiles."
      >
        <SpecimenGrid min={96}>
          {SEEDS.map((seed) => {
            const glyph = glyphs.get(seed);
            return (
              <SpecimenCell key={seed} label={seed}>
                {glyph ? <BotGlyph value={glyph} size="lg" /> : null}
              </SpecimenCell>
            );
          })}
        </SpecimenGrid>
      </SpecimenPanel>
      <SpecimenPanel
        title="Sizes"
        hint="The saved image at every BotGlyph size, as an uploaded avatar shows."
      >
        <SpecimenGrid min={96}>
          {SIZES.map((size) => (
            <SpecimenCell key={size} label={size}>
              {first ? <BotGlyph value={first} size={size} /> : null}
            </SpecimenCell>
          ))}
        </SpecimenGrid>
      </SpecimenPanel>
    </div>
  );
}
