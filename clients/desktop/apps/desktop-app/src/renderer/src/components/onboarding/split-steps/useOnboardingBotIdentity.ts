import { useEffect, useMemo, useRef, useState } from 'react';
import {
  failClientOperation,
  reportClientAppError,
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  useDefaultBotIdentity,
  useSharedBotsSnapshot,
  type DefaultBotIdentityControls,
} from '@canopy/app-state/bots';
import type {
  BotGlyph as BotGlyphValue,
  BotImageGlyph,
} from '@canopy/protocol/bot-glyph';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import {
  botSettingsFailureCopy,
  NEW_BOT_FIELD_ERRORS,
} from '@canopy/ui-app/bots';
import {
  drawBotTileAvatar,
  useBotColorTheme,
  type BotColorTheme,
} from '@canopy/ui-shared/components/bots';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

/** Names the step offers. None is taken by a built-in. */
export const BOT_NAME_SUGGESTIONS = ['Juno', 'Otto', 'Pixel', 'Sage'] as const;

/** How many tile avatars the step offers at once. */
const TILE_COUNT = 5;

/**
 * How long the picked tile waits before it is drawn, so typing a name with
 * the first tile picked draws once when the typing pauses, not on every key.
 */
const DRAW_DELAY_MS = 150;

const DEFAULT_GLYPH: BotGlyphValue = { kind: 'default' };

const VIEW = 'canopy.onboarding_bot_identity_view';
const SUBMIT = 'canopy.onboarding_bot_identity_submit';

/** Four fresh seeds for the tiles after the first, which follows the name. */
function freshSeeds(): readonly string[] {
  return Array.from({ length: TILE_COUNT - 1 }, () => crypto.randomUUID());
}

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

export interface OnboardingBotIdentity {
  /** The host can save the Orchestrator's name and avatar now. */
  readonly editable: boolean;
  /** What the field holds: empty keeps "Orchestrator". */
  readonly field: string;
  /** The name the card shows: the field, else "Orchestrator". */
  readonly shownName: string;
  readonly glyph: BotGlyphValue;
  readonly error: string | null;
  /** A save or a tile drawing runs, so Next waits. */
  readonly busy: boolean;
  readonly saving: boolean;
  readonly tileSeeds: readonly string[];
  readonly selectedTile: number | null;
  readonly theme: BotColorTheme | null;
  readonly rootRef: (element: HTMLDivElement | null) => void;
  readonly setName: (name: string) => void;
  readonly keep: () => void;
  readonly selectTile: (index: number) => void;
  readonly shuffle: () => void;
  readonly applyGenerated: (glyph: BotImageGlyph) => void;
  /** Sends `onboarding:bot_identity_view`. */
  readonly viewed: () => void;
  /** Saves the name and avatar; true when the step can move on. */
  readonly submit: () => Promise<boolean>;
}

function nameErrorCopy(identity: DefaultBotIdentityControls): string | null {
  if (identity.nameError === 'taken') return NEW_BOT_FIELD_ERRORS.nameTaken;
  if (identity.nameError === 'too_long')
    return NEW_BOT_FIELD_ERRORS.nameTooLong;
  if (identity.failure === null) return null;
  // A name another Bot took meanwhile says so; any other refusal has no
  // settings here to point at, so it asks for Next again, as the role step
  // does.
  return identity.failure === 'name_conflict'
    ? botSettingsFailureCopy(identity.failure)
    : 'Couldn’t save the name and avatar. Try again.';
}

/**
 * The "Make it yours" step's state (CAN-10443): the Orchestrator's name and
 * avatar, edited through the same hook as its settings, so the save goes
 * through the existing Bot edit route. It is kept for the whole flow, so
 * Back to the step finds it as left.
 *
 * The first tile is drawn from the name and follows it; Shuffle draws new
 * tiles. A picked tile is drawn to an image glyph as soon as it changes, so
 * Next saves what the card shows.
 */
export function useOnboardingBotIdentity(): OnboardingBotIdentity {
  const client = useOptionalCanopyClient();
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const identity = useDefaultBotIdentity(
    botsEnabled && client?.capabilities.bots === true ? client.bots : undefined,
    useSharedBotsSnapshot(),
  );
  // The field starts empty, with "Orchestrator" as its placeholder, or with
  // a custom name saved before (a replay); null until the person types.
  const [typed, setTyped] = useState<string | null>(null);
  const field = typed ?? (identity.canResetName ? identity.name : '');
  const [round, setRound] = useState(0);
  const [others, setOthers] = useState(freshSeeds);
  const [selectedTile, setSelectedTile] = useState<number | null>(null);
  const [generated, setGenerated] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const themeRef = useMemo(() => ({ current: element }), [element]);
  const theme = useBotColorTheme(themeRef);
  // A new theme object comes with every style change: redraw only when its
  // colors change.
  const themeKey = theme === null ? null : JSON.stringify(theme);
  const latestTheme = useRef(theme);
  latestTheme.current = theme;
  const setGlyph = useRef(identity.setGlyph);
  setGlyph.current = identity.setGlyph;

  const trimmed = field.trim();
  const nameSeed = trimmed === '' ? ORCHESTRATOR_LABEL : trimmed;
  const tileSeeds = useMemo(
    () => [round === 0 ? nameSeed : `${nameSeed}#${String(round)}`, ...others],
    [nameSeed, others, round],
  );
  const pickedSeed =
    selectedTile === null ? null : (tileSeeds[selectedTile] ?? null);

  useEffect(() => {
    const current = latestTheme.current;
    if (pickedSeed === null || current === null || themeKey === null) return;
    let cancelled = false;
    // Next waits while the tile is drawn, so it saves what the card shows.
    setDrawing(true);
    const timer = window.setTimeout((): void => {
      void drawTile(pickedSeed, current).then((glyph): void => {
        if (cancelled) return;
        setDrawing(false);
        setGlyph.current(glyph);
      });
    }, DRAW_DELAY_MS);
    return (): void => {
      cancelled = true;
      window.clearTimeout(timer);
      setDrawing(false);
    };
  }, [pickedSeed, themeKey]);

  const submit = async (): Promise<boolean> => {
    // A taken or too-long name is shown under the field and sends nothing,
    // so it is not a submit.
    if (identity.nameError !== null) return false;
    const context = {
      is_name_custom: trimmed !== '' && trimmed !== ORCHESTRATOR_LABEL,
      glyph_kind: identity.glyph.kind,
      is_glyph_generated: generated,
    };
    startClientOperation(SUBMIT, { context });
    const saved = await identity.save();
    if (saved) succeedClientOperation(SUBMIT, { context });
    else failClientOperation(SUBMIT, 'error', { context });
    return saved;
  };

  return {
    editable: identity.editable,
    field,
    shownName: trimmed === '' ? ORCHESTRATOR_LABEL : trimmed,
    glyph: identity.glyph,
    error: nameErrorCopy(identity),
    busy: identity.saving || drawing,
    saving: identity.saving,
    tileSeeds,
    selectedTile,
    theme,
    rootRef: setElement,
    // Only while the name can be saved, so the field never shows a name the
    // save would not send.
    setName: (name): void => {
      if (!identity.editable || identity.saving) return;
      setTyped(name);
      identity.setName(name);
    },
    keep: (): void => {
      if (!identity.editable || identity.saving) return;
      setTyped('');
      identity.setName('');
    },
    selectTile: (index): void => {
      setSelectedTile(index);
      setGenerated(false);
    },
    // New tiles, none picked: the avatar already drawn stays until the
    // person picks one of the new ones.
    shuffle: (): void => {
      setSelectedTile(null);
      setRound((value) => value + 1);
      setOthers(freshSeeds());
    },
    applyGenerated: (glyph): void => {
      setSelectedTile(null);
      setGenerated(true);
      identity.setGlyph(glyph);
    },
    viewed: (): void => {
      startClientOperation(VIEW);
      succeedClientOperation(VIEW);
    },
    submit,
  };
}
