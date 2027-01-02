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
} from '@canopy/app-state/bots';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  ORCHESTRATOR_LABEL,
  orchestratorDisplayName,
} from '@canopy/protocol/ui-labels';
import { useBotIdentityTiles } from '@/components/bots/useBotIdentityTiles';
import {
  useLabsExperimentEnabled,
  useLabsExperimentKnownOff,
} from '@/stores/labsExperimentsStore';

const SUBMIT = 'canopy.onboarding_bot_identity_submit';

const DEFAULT_GLYPH: BotGlyphValue = { kind: 'default' };

export type OnboardingBotAvailability = 'editable' | 'pending' | 'off';

export interface OnboardingBotIdentity {
  readonly editable: boolean;
  readonly availability: OnboardingBotAvailability;
  readonly shownName: string;
  readonly glyph: BotGlyphValue;
  readonly settled: boolean;
  readonly rootRef: (element: HTMLDivElement | null) => void;
  readonly submit: () => Promise<boolean>;
}

export function useOnboardingBotIdentity(): OnboardingBotIdentity {
  const client = useOptionalCanopyClient();
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botsKnownOff = useLabsExperimentKnownOff(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  const identity = useDefaultBotIdentity(
    botsEnabled && client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
  );
  const [suggested, setSuggested] = useState<string | null>(null);
  const name = suggested ?? (identity.canResetName ? identity.name : '');
  const trimmed = name.trim();
  const draftName = trimmed === '' ? ORCHESTRATOR_LABEL : trimmed;
  const [unsaved, setUnsaved] = useState(false);
  const editable = identity.editable;
  const hostEdits =
    client?.capabilities.bots === true && client.bots?.editBot !== undefined;
  const stored =
    snapshot.status === 'ready'
      ? snapshot.bots.find(
          (entry) =>
            entry.botId === APP_ADVISOR_BOT_ID &&
            entry.kind === 'default' &&
            entry.deletedAt === null,
        )
      : undefined;
  const noOrchestrator =
    snapshot.status === 'ready' &&
    snapshot.stale !== true &&
    stored === undefined;
  const availability: OnboardingBotAvailability = editable
    ? 'editable'
    : botsKnownOff || !hostEdits || noOrchestrator
      ? 'off'
      : 'pending';
  const [preselect, setPreselect] = useState<boolean | null>(null);
  const [drawnFor, setDrawnFor] = useState<string | null>(null);
  const tiles = useBotIdentityTiles({
    botId: APP_ADVISOR_BOT_ID,
    name,
    blankNameSeed: ORCHESTRATOR_LABEL,
    preselect: preselect === true,
    canDraw: editable,
    onDrawn: (glyph, preselected): void => {
      if (glyph.kind === 'default' && preselected) setPreselect(false);
      setDrawnFor(draftName);
      identity.setGlyph(glyph);
    },
  });
  if (preselect === null && editable && tiles.theme !== null) {
    setPreselect(identity.glyph.kind === 'default');
  }
  const setIdentityName = useRef(identity.setName);
  setIdentityName.current = identity.setName;

  const firstSuggestion = tiles.suggestions[0];
  const naming =
    suggested === null &&
    identity.editable &&
    !identity.saving &&
    !identity.canResetName &&
    firstSuggestion !== undefined;
  useEffect(() => {
    if (!naming || firstSuggestion === undefined) return;
    setSuggested(firstSuggestion);
    setIdentityName.current(firstSuggestion);
  }, [firstSuggestion, naming]);

  const drawing =
    preselect === true && (tiles.drawing || drawnFor !== draftName);

  const submit = async (): Promise<boolean> => {
    if (identity.nameError !== null) {
      setUnsaved(true);
      return false;
    }
    const context = {
      is_name_custom: trimmed !== '' && trimmed !== ORCHESTRATOR_LABEL,
      glyph_kind: identity.glyph.kind,
    };
    startClientOperation(SUBMIT, { context });
    try {
      const saved = await identity.save();
      setUnsaved(!saved);
      if (saved) {
        setPreselect(false);
        succeedClientOperation(SUBMIT, { context });
      } else {
        failClientOperation(SUBMIT, 'error', { context });
      }
      return saved;
    } catch (error: unknown) {
      setUnsaved(true);
      failClientOperation(SUBMIT, 'error', { context });
      throw error;
    }
  };

  return {
    editable,
    availability,
    shownName: unsaved ? orchestratorDisplayName(stored?.name) : draftName,
    glyph: unsaved ? (stored?.glyph ?? DEFAULT_GLYPH) : identity.glyph,
    settled: editable && !naming && !drawing && !identity.saving,
    rootRef: tiles.rootRef,
    submit,
  };
}
