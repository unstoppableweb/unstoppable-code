import { useEffect, useMemo, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { botNameTaken } from '@canopy/protocol/ui-labels';
import {
  drawBotTileAvatar,
  useBotColorTheme,
  type BotColorTheme,
} from '@canopy/ui-shared/components/bots';
import { pickBotNames } from '@/lib/onboarding/botNames';

const SUGGESTION_COUNT = 4;

const SUGGESTION_DRAW = 12;

const TILE_COUNT = 5;

const DRAW_DELAY_MS = 150;

const DEFAULT_GLYPH: BotGlyphValue = { kind: 'default' };

function freshSeeds(): readonly string[] {
  return Array.from({ length: TILE_COUNT - 1 }, () => crypto.randomUUID());
}

type TileChoice = { readonly tile: number | null } | null;

async function drawTile(
  seed: string,
  theme: BotColorTheme,
): Promise<BotGlyphValue> {
  try {
    return (await drawBotTileAvatar(seed, theme)) ?? DEFAULT_GLYPH;
  } catch (error: unknown) {
    reportClientAppError(error);
    return DEFAULT_GLYPH;
  }
}

export interface BotIdentityTilesOptions {
  readonly botId: string | undefined;
  readonly name: string;
  readonly blankNameSeed: string;
  readonly preselect: boolean;
  readonly canDraw: boolean;
  readonly onDrawn: (glyph: BotGlyphValue, preselected: boolean) => void;
}

export interface BotIdentityTiles {
  readonly suggestions: readonly string[];
  readonly tileSeeds: readonly string[];
  readonly selectedTile: number | null;
  readonly theme: BotColorTheme | null;
  readonly drawing: boolean;
  readonly rootRef: (element: HTMLDivElement | null) => void;
  readonly selectTile: (index: number) => void;
  readonly shuffle: () => void;
  readonly clearPick: () => void;
}

export function useBotIdentityTiles(
  options: BotIdentityTilesOptions,
): BotIdentityTiles {
  const { botId, canDraw, preselect } = options;
  const snapshot = useSharedBotsSnapshot();
  const [drawn] = useState(() => pickBotNames(SUGGESTION_DRAW));
  const bots = snapshot.status === 'ready' ? snapshot.bots : null;
  const suggestions = useMemo(
    () =>
      drawn
        .filter((name) => bots === null || !botNameTaken(name, botId, bots))
        .slice(0, SUGGESTION_COUNT),
    [botId, bots, drawn],
  );
  const [round, setRound] = useState(0);
  const [others, setOthers] = useState(freshSeeds);
  const [choice, setChoice] = useState<TileChoice>(null);
  const [drawing, setDrawing] = useState(false);
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const themeRef = useMemo(() => ({ current: element }), [element]);
  const theme = useBotColorTheme(themeRef);
  const themeKey = theme === null ? null : JSON.stringify(theme);
  const latestTheme = useRef(theme);
  latestTheme.current = theme;
  const onDrawn = useRef(options.onDrawn);
  onDrawn.current = options.onDrawn;

  const selectedTile = choice !== null ? choice.tile : preselect ? 0 : null;
  const preselected = useRef(false);
  preselected.current = choice === null;

  const trimmed = options.name.trim();
  const nameSeed = trimmed === '' ? options.blankNameSeed : trimmed;
  const tileSeeds = useMemo(
    () => [round === 0 ? nameSeed : `${nameSeed}#${String(round)}`, ...others],
    [nameSeed, others, round],
  );
  const pickedSeed =
    selectedTile === null ? null : (tileSeeds[selectedTile] ?? null);

  useEffect(() => {
    const current = latestTheme.current;
    if (
      pickedSeed === null ||
      current === null ||
      themeKey === null ||
      !canDraw
    )
      return;
    let cancelled = false;
    setDrawing(true);
    const timer = window.setTimeout((): void => {
      void drawTile(pickedSeed, current).then((glyph): void => {
        if (cancelled) return;
        setDrawing(false);
        onDrawn.current(glyph, preselected.current);
      });
    }, DRAW_DELAY_MS);
    return (): void => {
      cancelled = true;
      window.clearTimeout(timer);
      setDrawing(false);
    };
  }, [canDraw, pickedSeed, themeKey]);

  return {
    suggestions,
    tileSeeds,
    selectedTile,
    theme,
    drawing,
    rootRef: setElement,
    selectTile: (index): void => setChoice({ tile: index }),
    shuffle: (): void => {
      setChoice({ tile: null });
      setRound((value) => value + 1);
      setOthers(freshSeeds());
    },
    clearPick: (): void => setChoice({ tile: null }),
  };
}
