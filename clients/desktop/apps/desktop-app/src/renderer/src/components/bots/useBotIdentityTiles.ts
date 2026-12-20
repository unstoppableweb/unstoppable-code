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

/** How many name chips the card offers. */
const SUGGESTION_COUNT = 4;

/**
 * How many names are drawn when the card's state is made: more than the
 * chips show, so the chips stay full once names other Bots have are left
 * out (the Bots list can arrive after the draw).
 */
const SUGGESTION_DRAW = 12;

/** How many tile avatars the card offers at once. */
const TILE_COUNT = 5;

/**
 * How long the picked tile waits before it is drawn, so typing a name with
 * the first tile picked draws once when the typing pauses, not on every key.
 */
const DRAW_DELAY_MS = 150;

const DEFAULT_GLYPH: BotGlyphValue = { kind: 'default' };

/** Four fresh seeds for the tiles after the first, which follows the name. */
function freshSeeds(): readonly string[] {
  return Array.from({ length: TILE_COUNT - 1 }, () => crypto.randomUUID());
}

/**
 * The person's own tile choice. `null`: they haven't chosen, so the first
 * tile may be picked for them. `{ tile: index }`: they picked that tile.
 * `{ tile: null }`: they cleared the pick (Shuffle, Describe one, or another
 * avatar).
 */
type TileChoice = { readonly tile: number | null } | null;

/**
 * The tile for `seed` as an image glyph, or the default mark when the browser
 * can't draw it. The drawer throws on a color it can't read (CAN-10461), so a
 * throw counts as can't draw.
 */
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
  /**
   * The Bot being named, whose own names never count as taken (the
   * Orchestrator); undefined for a Bot not created yet.
   */
  readonly botId: string | undefined;
  /** What the name field holds. */
  readonly name: string;
  /** The first tile's seed while the name is blank. */
  readonly blankNameSeed: string;
  /** Whether the first tile is picked for the person until they choose. */
  readonly preselect: boolean;
  /** Whether a picked tile may be drawn now. */
  readonly canDraw: boolean;
  /**
   * A picked tile was drawn: its image glyph, or the default mark when it
   * couldn't be. `preselected`: it was the tile picked for the person.
   */
  readonly onDrawn: (glyph: BotGlyphValue, preselected: boolean) => void;
}

export interface BotIdentityTiles {
  /** The names the chips offer, drawn at random, none another Bot has. */
  readonly suggestions: readonly string[];
  readonly tileSeeds: readonly string[];
  readonly selectedTile: number | null;
  readonly theme: BotColorTheme | null;
  /** A picked tile is being drawn. */
  readonly drawing: boolean;
  readonly rootRef: (element: HTMLDivElement | null) => void;
  readonly selectTile: (index: number) => void;
  /** New tiles, none picked: the avatar already drawn stays. */
  readonly shuffle: () => void;
  /** No tile picked: another avatar was chosen. */
  readonly clearPick: () => void;
}

/**
 * The Bot identity card's suggestions and tile avatars (CAN-10443,
 * CAN-10526), shared by the onboarding's "Make it yours" step and the New
 * Bot setup's first step (CAN-10617). The first tile is drawn from the name
 * and follows it; Shuffle draws new tiles. A picked tile is drawn to an
 * image glyph as soon as it changes, so a save sends what the card shows.
 * Where the glyph goes, and what is saved, is the caller's.
 */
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
  // A new theme object comes with every style change: redraw only when its
  // colors change.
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
    // A save waits while the tile is drawn, so it saves what the card shows.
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
