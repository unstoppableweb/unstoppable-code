import { useEffect, useRef, useState } from 'react';
import {
  failClientOperation,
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
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import {
  botSettingsFailureCopy,
  NEW_BOT_FIELD_ERRORS,
} from '@canopy/ui-app/bots';
import type { BotColorTheme } from '@canopy/ui-shared/components/bots';
import { useBotIdentityTiles } from '@/components/bots/useBotIdentityTiles';
import {
  useLabsExperimentEnabled,
  useLabsExperimentKnownOff,
} from '@/stores/labsExperimentsStore';

const VIEW = 'canopy.onboarding_bot_identity_view';
const SUBMIT = 'canopy.onboarding_bot_identity_submit';

/**
 * Whether the Orchestrator's name and avatar can be saved: `editable` now,
 * `off` for good (Bots known off, or no edit route on this host), or
 * `pending` while Labs or the Bot registry is still read. A registry not yet
 * read lists as `unavailable`, like Bots turned off, so only Labs and the
 * host route can say `off`.
 */
export type OnboardingBotAvailability = 'editable' | 'pending' | 'off';

export interface OnboardingBotIdentity {
  /** The host can save the Orchestrator's name and avatar now. */
  readonly editable: boolean;
  readonly availability: OnboardingBotAvailability;
  /** What the field holds: empty keeps "Orchestrator". */
  readonly field: string;
  /** The names the chips offer, drawn at random for this person. */
  readonly suggestions: readonly string[];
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
 * The name chips are drawn at random from a large local pool once per flow
 * (CAN-10526), and the first one fills the field, so Next names the
 * Orchestrator unless the person picks or types another (or clears it, which
 * keeps "Orchestrator"). The first tile is drawn from the name and follows
 * it; Shuffle draws new tiles. A picked tile is drawn to an image glyph as
 * soon as it changes, so Next saves what the card shows. Until the person
 * picks a tile, shuffles or describes one, the first tile is picked for them
 * (CAN-10520), so a name alone saves a tile drawn from it.
 *
 * The name prefill happens once the name can be saved, not when the step
 * opens, and only while the Orchestrator still has its default name: a saved
 * "Orchestrator" can't be told from one never named, so a development
 * replay offers a new name too.
 */
export function useOnboardingBotIdentity(): OnboardingBotIdentity {
  const client = useOptionalCanopyClient();
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botsKnownOff = useLabsExperimentKnownOff(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  const identity = useDefaultBotIdentity(
    botsEnabled && client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
  );
  // The field starts with the first suggestion once the name can be saved,
  // or with a custom name saved before (a replay); null until then.
  const [typed, setTyped] = useState<string | null>(null);
  const field = typed ?? (identity.canResetName ? identity.name : '');
  const [generated, setGenerated] = useState(false);
  const editable = identity.editable;
  const hostEdits =
    client?.capabilities.bots === true && client.bots?.editBot !== undefined;
  // The registry always lists the Orchestrator, so a fresh read without it
  // can't name it. A stale read (the last one failed) may still.
  const noOrchestrator =
    snapshot.status === 'ready' &&
    snapshot.stale !== true &&
    !snapshot.bots.some(
      (entry) =>
        entry.botId === APP_ADVISOR_BOT_ID &&
        entry.kind === 'default' &&
        entry.deletedAt === null,
    );
  const availability: OnboardingBotAvailability = editable
    ? 'editable'
    : botsKnownOff || !hostEdits || noOrchestrator
      ? 'off'
      : 'pending';
  // Whether the first tile is picked for the person. It is settled once, when
  // the step first shows and the Orchestrator can be edited, not earlier in
  // the flow: an Orchestrator that has an avatar of its own by then (a
  // replay) keeps it, so Next never replaces it unasked. A theme means the
  // step showed: only this step mounts `rootRef`, and `useBotColorTheme`
  // keeps its theme once read.
  const [preselect, setPreselect] = useState<boolean | null>(null);
  const tiles = useBotIdentityTiles({
    botId: APP_ADVISOR_BOT_ID,
    name: field,
    blankNameSeed: ORCHESTRATOR_LABEL,
    preselect: preselect === true,
    // The save drops a glyph set before the Orchestrator can be edited.
    canDraw: editable,
    onDrawn: (glyph, preselected): void => {
      // The drawer couldn't draw the tile picked for the person: nothing
      // stays picked and the default mark is kept (CAN-10520). This holds
      // for the rest of the step, so a failure while typing falls back to
      // the default mark rather than retrying.
      if (glyph.kind === 'default' && preselected) setPreselect(false);
      identity.setGlyph(glyph);
    },
  });
  const { suggestions, theme } = tiles;
  // Set during render, React's pattern for state derived from other state;
  // the null check runs it once.
  if (preselect === null && editable && theme !== null) {
    setPreselect(identity.glyph.kind === 'default');
  }
  const setIdentityName = useRef(identity.setName);
  setIdentityName.current = identity.setName;

  const firstSuggestion = suggestions[0];
  const prefill =
    typed === null &&
    identity.editable &&
    !identity.saving &&
    !identity.canResetName &&
    firstSuggestion !== undefined;
  useEffect(() => {
    if (!prefill || firstSuggestion === undefined) return;
    setTyped(firstSuggestion);
    setIdentityName.current(firstSuggestion);
  }, [firstSuggestion, prefill]);

  const trimmed = field.trim();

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
    editable,
    availability,
    field,
    suggestions,
    shownName: trimmed === '' ? ORCHESTRATOR_LABEL : trimmed,
    glyph: identity.glyph,
    error: nameErrorCopy(identity),
    busy: identity.saving || tiles.drawing,
    saving: identity.saving,
    tileSeeds: tiles.tileSeeds,
    selectedTile: tiles.selectedTile,
    theme,
    rootRef: tiles.rootRef,
    // Only while the name can be saved, so the field never shows a name the
    // save would not send.
    setName: (name): void => {
      if (!identity.editable || identity.saving) return;
      setTyped(name);
      identity.setName(name);
    },
    selectTile: (index): void => {
      tiles.selectTile(index);
      setGenerated(false);
    },
    // New tiles, none picked: the avatar already drawn stays until the
    // person picks one of the new ones.
    shuffle: tiles.shuffle,
    applyGenerated: (glyph): void => {
      tiles.clearPick();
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
